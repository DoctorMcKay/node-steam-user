/**
 * This example shows how to download the manifest for a depot from a beta branch. If the branch is password-protected,
 * you need to know the beta's password.
 */

const APP_ID = 440;                        // The AppID of the app where you want to download a beta manifest
const DEPOT_ID = 441;                      // The ID of the depot whose manifest you want
const BRANCH_NAME = 'beta';                // The name of the beta branch
const BRANCH_PASSWORD = 'password';        // The password for the branch, or blank if it isn't password-protected

const STEAM_ACCOUNT_NAME = 'user';         // Username for your Steam account
const STEAM_ACCOUNT_PASSWORD = 'password'; // Password for your Steam account
const STEAM_ACCOUNT_2FA_SECRET = '';       // Your shared_secret if you have mobile authentication enabled, or blank to prompt for a code from stdin

const SteamUser = require('../index.js'); // change to `require('steam-user')` if running outside of the examples directory
const SteamTotp = require('steam-totp');

let user = new SteamUser();
user.logOn({
	accountName: STEAM_ACCOUNT_NAME,
	password: STEAM_ACCOUNT_PASSWORD,
	twoFactorCode: STEAM_ACCOUNT_2FA_SECRET ? SteamTotp.generateAuthCode(STEAM_ACCOUNT_2FA_SECRET) : undefined
});

user.on('loggedOn', async () => {
	console.log(`Logged on to Steam as ${user.steamID.steam3()}`);

	// First we need to download product info for the app so we can find the manifest id for the depot we want.
	// This will probably crash if we don't have a token for the app and it's private to only owners.
	// Though we need to own it anyway to get the depot decryption key.
	let depots = (await user.getProductInfo([APP_ID], [], true)).apps[APP_ID].appinfo.depots;

	// Branches without a password are listed in regular appinfo, so try there first.
	let manifestId = getManifestGid(depots, DEPOT_ID, BRANCH_NAME);

	if (!manifestId) {
		// Password-protected branches aren't included in regular appinfo at all. First we exchange the beta password for
		// the branch's key, then use that key to request the depots section for the private branch.
		if (!BRANCH_PASSWORD) {
			throw new Error(`Branch "${BRANCH_NAME}" either does not exist or is password-protected`);
		}

		console.log('Checking beta password');
		let {keys} = await user.getAppBetaDecryptionKeys(APP_ID, BRANCH_PASSWORD);

		if (!keys[BRANCH_NAME]) {
			throw new Error(`Beta password incorrect for branch "${BRANCH_NAME}"`);
		}

		console.log('Requesting private beta depot section');
		let {depots: privateDepots} = await user.getPrivateBetaDepotSection(APP_ID, BRANCH_NAME, keys[BRANCH_NAME]);
		manifestId = getManifestGid(privateDepots, DEPOT_ID, BRANCH_NAME);
	}

	if (!manifestId) {
		throw new Error(`No manifest available for branch "${BRANCH_NAME}" in depot ${DEPOT_ID}`);
	}

	console.log(`Manifest ID is ${manifestId}`);

	// Now that we have the manifest id, we can download the manifest. getManifest will take care of retrieving
	// the depot decryption key as well as the manifest request code. Retrieving the manifest request code is actually
	// the only reason we need to pass the branch name and password to getManifest,
	console.log('Downloading manifest');
	let manifest = await user.getManifest(APP_ID, DEPOT_ID, manifestId, BRANCH_NAME, BRANCH_PASSWORD);

	let filename = `manifest_${manifestId}.json`;
	require('fs').writeFileSync(filename, JSON.stringify(manifest, undefined, '\t'));
	console.log(`Manifest written to ${filename}`);

	user.logOff();
});

function getManifestGid(depots, depotId, branchName) {
	let depot = depots && depots[depotId];
	return depot && depot.manifests && depot.manifests[branchName] && depot.manifests[branchName].gid;
}
