const fs = require('fs');
const path = require('path');
const { configured } = require('../electron/license.cjs');
const { checkRelease, reviewBlockers } = require('./check-beta-release.cjs');
const root = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'electron/commerce.config.json'), 'utf8'));
const checks = JSON.parse(fs.readFileSync(path.join(root, 'commercial-release.json'), 'utf8'));
const required = ['sellerApproved', 'checkoutAndRenewalTested', 'thirdPartyDistributionReviewed',
  'cleanWindowsVoiceSetupTested', 'signedInstallerTested', 'customerTermsAndSupportReady'];
const blockers = reviewBlockers(checks, root, required);
if (!configured(config)) blockers.unshift('commercial store/product/variant configuration');
if (config.mode !== 'commercial') blockers.unshift('commercial mode must be enabled for paid release');
checkRelease().then(report => {
  blockers.push(...report.blockers);
  if (blockers.length) {
    console.error('Commercial release blocked:\n- ' + [...new Set(blockers)].join('\n- '));
    process.exitCode = 1;
  } else console.log('Recorded launch checks and local payload verification passed.');
}).catch(error => { console.error(error.message); process.exitCode = 1; });
