import { pathToFileURL } from 'node:url';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export function validateReleasePolicy({ tag, prerelease = false, allowUnsignedMac = false }) {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag || '')) throw new Error('Invalid release tag');
  if (tag.includes('-') && !prerelease) throw new Error('A prerelease tag must be explicitly marked as a prerelease; it cannot enter the stable channel.');
  if (allowUnsignedMac && (!prerelease || !/^v\d+\.\d+\.\d+-dev(?:\.\d+)?$/.test(tag))) {
    throw new Error('Ad-hoc macOS signing requires an explicit -dev or -dev.N prerelease.');
  }
  return { tag, prerelease, allowUnsignedMac };
}

// Only availability flags reach preflight. Both architectures must use the
// same signing mode, and signed builds must pass final DMG verification.
export function macSigningMode(policy, hasCertificate, hasNotary) {
  if (hasCertificate && hasNotary) return 'developer-id';
  if (policy.allowUnsignedMac) return 'adhoc';
  if (!hasCertificate) throw new Error('Missing macOS Developer ID inputs. Refusing to publish an ad-hoc build.');
  throw new Error('Missing Apple notarization inputs. Refusing to publish an unnotarized build.');
}

// Recheck the actual publish inputs after the matrix builds merge. Tag events
// have no workflow_dispatch inputs, so an absent flag means stable.
export function verifyPublishAssets({ tag, prerelease, signing, files }) {
  if (!['developer-id', 'adhoc'].includes(signing)) throw new Error('Missing macOS signing result.');
  validateReleasePolicy({ tag, prerelease, allowUnsignedMac: signing === 'adhoc' });
  const images = files.filter(name => name.endsWith('.dmg'));
  if (images.length !== 2 || !['arm64', 'x64'].every(arch => images.includes(`G0DM0D3-${tag.slice(1)}-macos-${arch}.dmg`))) {
    throw new Error('Expected exactly one macOS disk image for each architecture at the release version.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check-assets') {
    verifyPublishAssets({ tag: process.env.TAG, prerelease: process.env.PRERELEASE === 'true',
      signing: process.env.MAC_SIGNING, files: readdirSync('release-assets') });
    process.exit(0);
  }
  const { RAW_INPUT_TAG, RAW_REF, REF_TYPE, HAS_CERTIFICATE, HAS_NOTARY, GITHUB_OUTPUT } = process.env;
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const tag = RAW_INPUT_TAG || (REF_TYPE === 'tag' ? RAW_REF : '') || `v${version}`;
  const policy = validateReleasePolicy({ tag, prerelease: process.env.PRERELEASE === 'true', allowUnsignedMac: process.env.ALLOW_UNSIGNED === 'true' });
  // workflow_dispatch may run on a branch while naming an existing tag. Never
  // label binaries built from one commit as a release of another commit.
  let taggedCommit;
  try { taggedCommit = execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  if (taggedCommit && taggedCommit !== execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()) throw new Error('Release tag points to a different commit than this build. Check out the tag or choose a new version.');
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match package.json version ${version}`);
  const signing = macSigningMode(policy, HAS_CERTIFICATE === 'true', HAS_NOTARY === 'true');
  console.log(`${tag} macOS signing mode = ${signing}`);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `version=${version}\nmac_signing=${signing}\n`);
}
