const assert = require('assert');

const SteamID = require('steamid');

const SteamUser = require('../index.js');
const SteamUserMessages = require('../components/03-messages.js');
const Schema = require('../protobufs/generated/_load.js');

const APPID_WITH_INFO = 400;
const APPID_WITHOUT_INFO = 401;

const APPINFO_VDF = '"appinfo"\n{\n\t"appid"\t\t"400"\n\t"common"\n\t{\n\t\t"name"\t\t"Portal"\n\t}\n}\n\0';

/**
 * Builds a ClientPICSProductInfoResponse body as getProductInfo receives it, with one app that has a buffer and one
 * app that has no buffer (Steam sends missing_token=true and omits the buffer when it can't send appinfo).
 * @returns {object}
 */
function buildResponseBody() {
	let encoded = Schema.CMsgClientPICSProductInfoResponse.encode({
		apps: [
			{
				appid: APPID_WITH_INFO,
				change_number: 100,
				missing_token: false,
				buffer: Buffer.from(APPINFO_VDF)
			},
			{
				appid: APPID_WITHOUT_INFO,
				change_number: 200,
				missing_token: true
			}
		]
	}).finish();

	// Decoding turns the absent buffer into null, which is what getProductInfo receives
	return SteamUserMessages._decodeProto(Schema.CMsgClientPICSProductInfoResponse, encoded);
}

/**
 * Calls getProductInfo and feeds it the crafted response through the job callback that _send registered.
 * @param {boolean} enablePicsCache
 * @returns {Promise<{user: SteamUser, result: object}>}
 */
async function requestProductInfo(enablePicsCache) {
	let user = new SteamUser({dataDirectory: null, enablePicsCache});
	user.steamID = new SteamID('76561198006409530');
	user._connection = {send: () => {}};

	let resultPromise = user.getProductInfo([APPID_WITH_INFO, APPID_WITHOUT_INFO], []);

	let responseCallback = user._jobs.get(user._currentJobID.toString());
	assert.ok(responseCallback, 'getProductInfo did not register a response callback');

	// _handleMessage invokes this callback with the decoded response body when the response arrives
	await responseCallback.call(user, buildResponseBody(), {}, null);

	let result = await resultPromise;
	return {user, result};
}

/**
 * @param {SteamUser} user
 * @param {object} result
 * @param {boolean} enablePicsCache
 */
function assertProductInfo(user, result, enablePicsCache) {
	// The app that has a buffer is parsed normally
	assert.strictEqual(result.apps[APPID_WITH_INFO].changenumber, 100);
	assert.strictEqual(result.apps[APPID_WITH_INFO].missingToken, false);
	assert.strictEqual(result.apps[APPID_WITH_INFO].appinfo.appid, '400');
	assert.strictEqual(result.apps[APPID_WITH_INFO].appinfo.common.name, 'Portal');

	// The app without a buffer does not crash; it gets null appinfo, same as the package path
	assert.strictEqual(result.apps[APPID_WITHOUT_INFO].changenumber, 200);
	assert.strictEqual(result.apps[APPID_WITHOUT_INFO].missingToken, true);
	assert.strictEqual(result.apps[APPID_WITHOUT_INFO].appinfo, null);

	if (enablePicsCache) {
		assert.strictEqual(user.picsCache.apps[APPID_WITH_INFO].appinfo.common.name, 'Portal');
		assert.strictEqual(user.picsCache.apps[APPID_WITHOUT_INFO].appinfo, null);
	}
}

(async () => {
	for (let enablePicsCache of [false, true]) {
		let {user, result} = await requestProductInfo(enablePicsCache);
		assertProductInfo(user, result, enablePicsCache);
		console.log(`ok - getProductInfo handles an app without a buffer (enablePicsCache=${enablePicsCache})`);
	}
})().catch((ex) => {
	console.error(ex);
	process.exit(1);
});
