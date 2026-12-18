const BinaryKVParser = require('binarykvparser');
const StdLib = require('@doctormckay/stdlib');
const SteamID = require('steamid');
const VDF = require('kvparser');

const Helpers = require('./helpers.js');

const EBillingType = require('../enums/EBillingType.js');
const ELicenseFlags = require('../enums/ELicenseFlags.js');
const EMsg = require('../enums/EMsg.js');
const EResult = require('../enums/EResult.js');

const SteamUserBase = require('./00-base.js');
const SteamUserAppAuth = require('./appauth.js');

// This package is implicitly owned by anonymous users. They don't receive a license list, and should instead just
// automatically assume that they own package 17906 (and no others, including 0).
// https://steamdb.info/sub/17906/
const ANONYMOUS_DEDICATED_SERVER_COMP = 17906;

const PICSRequestType = {
	User: 0,
	Changelist: 1,
	Licenses: 2,
	PackageContents: 3,
	AddToCache: 4
};

/**
 * @typedef PackageFilter
 * @type {object}
 * @property {boolean} [excludeFree=false]
 * @property {boolean} [excludeShared=false]
 * @property {boolean} [excludeExpiring=false]
 */

/**
 * @callback PackageFilterFunction
 * @property {Proto_CMsgClientLicenseList_License} packageDetails
 * @property {number} [idx]
 * @property {Proto_CMsgClientLicenseList_License[]} [allPackages]
 * @returns {boolean}
 */

class SteamUserApps extends SteamUserAppAuth {
	/**
	 * Tell Steam that you're "playing" zero or more games.
	 * @param {array} apps - Array of integers (AppIDs) or strings (non-Steam game names) for the games you're playing. Empty to play nothing.
	 * @param {boolean} [force=false] If true, kick any other sessions logged into this account and playing games from Steam
	 */
	gamesPlayed(apps, force) {
		if (!(apps instanceof Array)) {
			apps = [apps];
		}

		let execute = async () => {
			if (this._playingBlocked && force) {
				await this.kickPlayingSession();
			}

			let processedApps = apps.map((app) => {
				if (typeof app == 'string') {
					app = { game_id: '15190414816125648896', game_extra_info: app };
				} else if (typeof app != 'object') {
					app = { game_id: app };
				}

				if (typeof app.game_ip_address == 'number') {
					app.game_ip_address = { v4: app.game_ip_address };
				}

				return app;
			});

			this._send(EMsg.ClientGamesPlayedWithDataBlob, { games_played: processedApps });

			processedApps.forEach((app) => {
				if (app.game_id > Math.pow(2, 32)) {
					// It's a non-Steam game.
					return;
				}

				let appid = parseInt(app.game_id, 10);
				if (!this._playingAppIds.includes(appid)) {
					this.emit('appLaunched', appid);
				}
			});

			this._playingAppIds.forEach((appid) => {
				if (!processedApps.some(app => app.game_id == appid)) {
					this.emit('appQuit', appid);
				}
			});

			this._playingAppIds = processedApps.filter(app => app.game_id < Math.pow(2, 32)).map(app => parseInt(app.game_id, 10));
		};

		execute().catch(() => {
		});
	}

	/**
	 * Kick any other session logged into your account which is playing a game from Steam.
	 * @param {function} [callback]
	 * @returns {Promise<{playingApp: number}>}
	 */
	kickPlayingSession(callback) {
		return StdLib.Promises.callbackPromise([], callback, true, (resolve, reject) => {
			this._send(EMsg.ClientKickPlayingSession, {});
			Helpers.onceTimeout(10000, this, 'playingState', (err, blocked, playingApp) => {
				if (err) {
					return reject(err);
				} else if (blocked) {
					return reject(new Error('Cannot kick other session'));
				} else {
					return resolve({ playingApp });
				}
			});
		});
	}

	/**
	 * Get count of people playing a Steam app. Use appid 0 to get number of people connected to Steam.
	 * @param {int} appid
	 * @param {function} [callback]
	 * @returns {Promise<{playerCount: number}>}
	 */
	getPlayerCount(appid, callback) {
		return StdLib.Promises.timeoutCallbackPromise(10000, ['playerCount'], callback, (resolve, reject) => {
			this._send(EMsg.ClientGetNumberOfCurrentPlayersDP, { appid }, (body) => {
				let err = Helpers.eresultError(body.eresult);
				if (err) {
					reject(err);
				} else {
					resolve({ playerCount: body.player_count });
				}
			});
		});
	}

	/**
	 * Get a list of apps or packages which have changed since a particular changenumber.
	 * @param {int} sinceChangenumber - Changenumber to get changes since. Use 0 to get the latest changenumber, but nothing else
	 * @param {function} [callback]
	 * @returns {Promise<{currentChangeNumber: number, appChanges: object[], packageChanges: object[]}>}
	 */
	getProductChanges(sinceChangenumber, callback) {
		let args = ['currentChangeNumber', 'appChanges', 'packageChanges'];
		return StdLib.Promises.timeoutCallbackPromise(10000, args, callback, (resolve, reject) => {
			this._send(EMsg.ClientPICSChangesSinceRequest, {
				since_change_number: sinceChangenumber,
				send_app_info_changes: true,
				send_package_info_changes: true
			}, (body) => {
				resolve({
					currentChangeNumber: body.current_change_number,
					appChanges: body.app_changes,
					packageChanges: body.package_changes
				});
			});
		});
	}

	/**
	 * @param {apps: Object<string, {changenumber: number, missingToken: boolean, appinfo: object}>, packages: Object<string, {changenumber: number, missingToken: boolean, packageinfo: object}>} - Response from getProductInfo
	 * @returns {Promise}
	 * @protected
	 */
	async _saveProductInfo({ apps, packages }) {
		if (!this.options.savePicsCache) {
			return [];
		}

		let toSave = {};

		for (let appid in apps) {
			let app = apps[appid];
			// We want to avoid saving apps that have no appinfo or are missing a token
			// Public only apps are weird...
			if (!app || !app.appinfo || (app.missingToken && !app.appinfo.public_only)) {
				continue;
			}
			let filename = `app_info_${appid}.json`;
			let contents = JSON.stringify(app);
			toSave[filename] = contents;
		}

		for (let packageid in packages) {
			let pkg = packages[packageid];
			if (!pkg || !pkg.packageinfo || pkg.missingToken) {
				continue;
			}
			let filename = `package_info_${packageid}.json`;
			let contents = JSON.stringify(pkg);
			toSave[filename] = contents;
		}

		if (Object.keys(toSave).length === 0) {
			return [];
		}

		try {
			return await this._saveFiles(toSave);
		} catch (ex) {
			this.emit('debug', `Error saving PICS cache to disk: ${ex.message}`);
			return [];
		}
	}

	/**
	 * Get cached product info.
	 * @param {object[]} apps - Array of apps {appid, access_token}
	 * @param {object[]} packages - Array of packages {packageid, access_token}
	 * @returns {Promise<{apps: Object<string, {changenumber: number, missingToken: boolean, appinfo: object}>, packages: Object<string, {changenumber: number, missingToken: boolean, packageinfo: object}>, notCachedApps: number[], notCachedPackages: number[]}>}
	 * @protected
	 */
	async _getCachedProductInfo(apps, packages) {
		let response = {
			apps: {},
			packages: {},
			notCachedApps: [],
			notCachedPackages: []
		};

		// With pics cache disabled, we cannot assure pics cache is up to date.
		if (!this.options.enablePicsCache) {
			return response;
		}

		// From this point, we can assume pics cache is up to date (via changelist updates).
		for (let { appid } of apps) {
			if (this.picsCache.apps[appid]) {
				response.apps[appid] = this.picsCache.apps[appid];
			} else {
				response.notCachedApps.push(appid);
			}
		}
		for (let { packageid } of packages) {
			if (this.picsCache.packages[packageid]) {
				response.packages[packageid] = this.picsCache.packages[packageid];
			} else {
				response.notCachedPackages.push(packageid);
			}
		}

		// If everything was already in memory cache, we're done.
		if (response.notCachedApps.length === 0 && response.notCachedPackages.length === 0) {
			return response;
		}

		// If pics cache is not being saved to disk, we're done.
		if (!this.options.savePicsCache) {
			return response;
		}

		// Otherwise, we try loading the missing apps & packages from disk.
		let appids = response.notCachedApps;
		let packageids = response.notCachedPackages;
		response.notCachedApps = [];
		response.notCachedPackages = [];

		let appFiles = {};
		let packageFiles = {};
		for (let appid of appids) {
			let filename = `app_info_${appid}.json`;
			appFiles[filename] = appid;
		}
		for (let packageid of packageids) {
			let filename = `package_info_${packageid}.json`;
			packageFiles[filename] = packageid;
		}
		let files = await this._readFiles(Object.keys(appFiles).concat(Object.keys(packageFiles)));

		for (let { filename, error, contents } of files) {
			if (Buffer.isBuffer(contents)) {
				contents = contents.toString('utf8');
			}
			let appid = appFiles[filename];
			let packageid = packageFiles[filename];

			if (appid !== undefined) {
				if (error || !contents) {
					response.notCachedApps.push(appid);
				} else {
					try {
						let parsed = JSON.parse(contents);
						if (!parsed || typeof parsed !== 'object') {
							throw new Error('Cached app info is not an object');
						}
						// Save to memory cache
						this.picsCache.apps[appid] = parsed;
						response.apps[appid] = parsed;
					} catch (ex) {
						// A corrupted cache file shouldn't take down the whole request
						this.emit('debug', `Error parsing cached app info for ${appid}: ${ex.message}`);
						response.notCachedApps.push(appid);
					}
				}
			} else if (packageid !== undefined) { // Remember, package ID can be 0
				if (error || !contents) {
					response.notCachedPackages.push(packageid);
				} else {
					try {
						let parsed = JSON.parse(contents);
						if (!parsed || typeof parsed !== 'object') {
							throw new Error('Cached package info is not an object');
						}
						this.picsCache.packages[packageid] = parsed;
						response.packages[packageid] = parsed;
					} catch (ex) {
						this.emit('debug', `Error parsing cached package info for ${packageid}: ${ex.message}`);
						response.notCachedPackages.push(packageid);
					}
				}
			} else {
				this.emit('debug', `Error retrieving origins of file ${filename}`);
			}
		}

		return response;
	}

	/**
	 * Send a single ClientPICSProductInfoRequest and collect all multi-part responses.
	 * Rejects promptly if the connection drops or if no response packet arrives within inactivityTimeoutMs.
	 * @param {object[]} apps
	 * @param {object[]} packages
	 * @param {boolean} [metaDataOnly=false]
	 * @param {number} [inactivityTimeoutMs=60000]
	 * @returns {Promise<{apps: object[], packages: object[], unknownAppids: number[], unknownPackageids: number[]}>}
	 * @protected
	 */
	_sendPICSProductInfoRequest(apps, packages, metaDataOnly = false, inactivityTimeoutMs = 60000) {
		return new Promise((resolve, reject) => {
			if (!this.steamID) {
				return reject(new Error('Not logged on'));
			}

			let remainingAppIds = new Set(apps.map(app => app.appid));
			let remainingPackageIds = new Set(packages.map(pkg => pkg.packageid));
			let unknownAppSet = new Set();
			let unknownPkgSet = new Set();
			let collected = {
				apps: [],
				packages: [],
				unknownAppids: [],
				unknownPackageids: []
			};

			let finished = false;
			let inactivityTimer = null;

			let cleanup = () => {
				if (inactivityTimer) {
					clearTimeout(inactivityTimer);
					inactivityTimer = null;
				}
				this.removeListener('disconnected', onDisconnect);
			};

			let finishResolve = () => {
				if (finished) {
					return;
				}
				finished = true;
				cleanup();
				resolve(collected);
			};

			let finishReject = (err) => {
				if (finished) {
					return;
				}
				finished = true;
				cleanup();
				reject(err);
			};

			let resetTimer = () => {
				if (inactivityTimer) {
					clearTimeout(inactivityTimer);
				}
				inactivityTimer = setTimeout(() => {
					finishReject(new Error('Request timed out'));
				}, inactivityTimeoutMs);
			};

			let onDisconnect = () => {
				finishReject(new Error('Disconnected'));
			};

			this.once('disconnected', onDisconnect);
			resetTimer();

			let payload = metaDataOnly ? { apps, packages, meta_data_only: true } : { apps, packages };
			// Function to handle response of ClientPICSProductInfoRequest (may be called multiple times)
			this._send(EMsg.ClientPICSProductInfoRequest, payload, (body) => {
				if (finished) {
					return;
				}

				try {
					resetTimer();

					for (let app of (body.apps || [])) {
						collected.apps.push(app);
						remainingAppIds.delete(app.appid);
					}

					for (let pkg of (body.packages || [])) {
						collected.packages.push(pkg);
						remainingPackageIds.delete(pkg.packageid);
					}

					// Some requested apps/packages might not exist, or we might not have access to them. Steam
					// reports these separately instead of including them in body.apps/body.packages, so we need to
					// remove them from our "still waiting on" lists here too. Otherwise we'd wait forever (until the
					// request times out) for data that Steam is never going to send us.
					for (let appid of (body.unknown_appids || [])) {
						if (!unknownAppSet.has(appid)) {
							unknownAppSet.add(appid);
							collected.unknownAppids.push(appid);
						}
						remainingAppIds.delete(appid);
					}

					for (let packageid of (body.unknown_packageids || [])) {
						if (!unknownPkgSet.has(packageid)) {
							unknownPkgSet.add(packageid);
							collected.unknownPackageids.push(packageid);
						}
						remainingPackageIds.delete(packageid);
					}

					// remainingAppIds and remainingPackageIds contain the IDs that we're still waiting on data for
					if (!body.response_pending || (remainingAppIds.size === 0 && remainingPackageIds.size === 0)) {
						finishResolve();
					}
				} catch (ex) {
					finishReject(ex);
				}
			});
		});
	}

	/**
	 * Get info about some apps and/or packages from Steam.
	 * @param {int[]|object[]} apps - Array of AppIDs. May be empty. May also contain objects with keys {appid, access_token}
	 * @param {int[]|object[]} packages - Array of package IDs. May be empty. May also contain objects with keys {packageid, access_token}
	 * @param {boolean} inclTokens - If true, automatically retrieve access tokens if needed
	 * @param {function} callback
	 * @param {int} [requestType] - Don't touch
	 * @returns {Promise<{apps: Object<string, {changenumber: number, missingToken: boolean, appinfo: object}>, packages: Object<string, {changenumber: number, missingToken: boolean, packageinfo: object}>, unknownApps: number[], unknownPackages: number[]}>}
	 * @protected
	 */
	_getProductInfo(apps, packages, inclTokens, callback, requestType = PICSRequestType.User) {
		// Steam can send us the full response in multiple responses, so we need to buffer them into one callback
		return StdLib.Promises.timeoutCallbackPromise(7200000, ['apps', 'packages', 'unknownApps', 'unknownPackages'], callback, async (resolve, reject) => {
			try {
				let seenAppIds = new Set();
				let seenPackageIds = new Set();
				let response = {
					apps: {},
					packages: {},
					unknownApps: [],
					unknownPackages: []
				};
				let unknownAppSet = new Set();
				let unknownPkgSet = new Set();

				// Preprocess input: apps and packages
				let normalizedApps = [];
				for (let app of apps) {
					let isObj = typeof app === 'object' && app !== null;
					let appid = parseInt(isObj ? app.appid : app, 10);
					// Ensure uniqueness to prevent nasty bugs
					if (isNaN(appid) || seenAppIds.has(appid)) {
						continue;
					}
					seenAppIds.add(appid);
					normalizedApps.push(isObj ? Object.assign({}, app, { appid }) : { appid });
				}
				apps = normalizedApps;

				let licenseTokenMap = null;
				if (inclTokens && packages.length > 0 && this.licenses) {
					licenseTokenMap = new Map();
					for (let lic of this.licenses) {
						if (lic.access_token && lic.access_token != 0) {
							licenseTokenMap.set(lic.package_id, lic.access_token);
						}
					}
				}

				let normalizedPackages = [];
				for (let pkg of packages) {
					let isObj = typeof pkg === 'object' && pkg !== null;
					let packageid = parseInt(isObj ? pkg.packageid : pkg, 10);
					// Ensure uniqueness to prevent nasty bugs
					if (isNaN(packageid) || seenPackageIds.has(packageid)) {
						continue;
					}
					seenPackageIds.add(packageid);
					let entry = isObj ? Object.assign({}, pkg, { packageid }) : { packageid };
					if (inclTokens && !entry.access_token && licenseTokenMap && licenseTokenMap.has(packageid)) {
						// Check if we have a license for this package which includes a token
						let token = licenseTokenMap.get(packageid);
						this.emit('debug', `Using token "${token}" from license for package ${packageid}`);
						entry.access_token = token;
					}
					normalizedPackages.push(entry);
				}
				packages = normalizedPackages;

				// If we have no apps or packages, we're done
				if (apps.length === 0 && packages.length === 0) {
					return resolve(response);
				}

				let recordUnknowns = (unknownAppids, unknownPackageids) => {
					for (let appid of unknownAppids) {
						if (!unknownAppSet.has(appid)) {
							unknownAppSet.add(appid);
							response.unknownApps.push(appid);
						}
					}
					for (let packageid of unknownPackageids) {
						if (!unknownPkgSet.has(packageid)) {
							unknownPkgSet.add(packageid);
							response.unknownPackages.push(packageid);
						}
					}

					// Remember (in the internal PICS cache only - not in the response we hand back to the caller,
					// since the public contract is that unknown ids show up in unknownApps/unknownPackages, not in
					// apps/packages) that Steam doesn't have info for these, so that we don't treat them as "not yet
					// fetched" forever. Without this, every future ownership check would keep re-warning about them
					// (they'd never show up as cached), and we'd keep re-requesting them from Steam too.
					if (this.options.enablePicsCache) {
						let cache = this.picsCache;
						cache.apps = cache.apps || {};
						cache.packages = cache.packages || {};

						for (let appid of unknownAppids) {
							cache.apps[appid] = cache.apps[appid] || { sha: null, changenumber: 0, missingToken: false, appinfo: null };
						}
						for (let packageid of unknownPackageids) {
							cache.packages[packageid] = cache.packages[packageid] || { sha: null, changenumber: 0, missingToken: false, packageinfo: null };
						}
					}
				};

				let applyFullResponse = (rawResult) => {
					recordUnknowns(rawResult.unknownAppids, rawResult.unknownPackageids);

					// If we're using the PICS cache, then add the items in this response to it
					let cache = this.options.enablePicsCache ? this.picsCache : null;
					if (cache) {
						cache.apps = cache.apps || {};
						cache.packages = cache.packages || {};
					}

					for (let app of rawResult.apps) {
						let data = parsePICSApp(app);

						if (cache) {
							if ((!cache.apps[app.appid] && requestType == PICSRequestType.Changelist) || (cache.apps[app.appid] && cache.apps[app.appid].changenumber != data.changenumber)) {
								// Only emit the event if we previously didn't have the appinfo, or if the changenumber changed
								this.emit('appUpdate', app.appid, data);
							}
							cache.apps[app.appid] = data;
						}

						response.apps[app.appid] = data;
					}

					for (let pkg of rawResult.packages) {
						let data = parsePICSPackage(pkg);

						if (cache) {
							if ((!cache.packages[pkg.packageid] && requestType == PICSRequestType.Changelist) || (cache.packages[pkg.packageid] && cache.packages[pkg.packageid].changenumber != data.changenumber)) {
								this.emit('packageUpdate', pkg.packageid, data);
							}
							cache.packages[pkg.packageid] = data;

							// Request info for all the apps in this package, if this request didn't originate from the license list or changelist, because then we'll first process all packages before requesting all package contents
							if (requestType != PICSRequestType.Licenses && requestType != PICSRequestType.Changelist) {
								let pkgAppids = (data.packageinfo || {}).appids || [];
								if (pkgAppids.length > 0) {
									this.getProductInfo(pkgAppids, [], false, null, PICSRequestType.PackageContents).catch(() => { });
								}
							}
						}

						response.packages[pkg.packageid] = data;
					}
				};

				// If we don't use PICS cache or require fresh product info for changelist request, then just perform a normal request
				if (!this.options.enablePicsCache || requestType == PICSRequestType.Changelist) {
					let rawResult = await this._sendPICSProductInfoRequest(apps, packages, false);
					applyFullResponse(rawResult);

					if (inclTokens) {
						let tokenlessAppids = [];
						let tokenlessPackages = [];
						let appsWithToken = new Set(apps.filter(a => a.access_token).map(a => a.appid));
						let pkgsWithToken = new Set(packages.filter(p => p.access_token).map(p => p.packageid));

						for (let appid in response.apps) {
							let numericId = parseInt(appid, 10);
							if (response.apps[appid].missingToken && !appsWithToken.has(numericId)) {
								tokenlessAppids.push(numericId);
							}
						}

						for (let packageid in response.packages) {
							let numericId = parseInt(packageid, 10);
							if (response.packages[packageid].missingToken && !pkgsWithToken.has(numericId)) {
								tokenlessPackages.push(numericId);
							}
						}

						if (tokenlessAppids.length > 0 || tokenlessPackages.length > 0) {
							let { appTokens, packageTokens } = await this.getProductAccessToken(tokenlessAppids, tokenlessPackages);
							let tokenApps = [];
							let tokenPackages = [];

							for (let appid in appTokens) {
								if (appTokens[appid] && appTokens[appid] != '0') {
									tokenApps.push({ appid: parseInt(appid, 10), access_token: appTokens[appid] });
								}
							}

							for (let packageid in packageTokens) {
								if (packageTokens[packageid] && packageTokens[packageid] != '0') {
									tokenPackages.push({ packageid: parseInt(packageid, 10), access_token: packageTokens[packageid] });
								}
							}

							if (tokenApps.length > 0 || tokenPackages.length > 0) {
								let tokenResult = await this._sendPICSProductInfoRequest(tokenApps, tokenPackages, false);
								applyFullResponse(tokenResult);

								for (let app of tokenResult.apps) {
									if (unknownAppSet.delete(app.appid)) {
										let idx = response.unknownApps.indexOf(app.appid);
										if (idx != -1) {
											response.unknownApps.splice(idx, 1);
										}
									}
								}
								for (let pkg of tokenResult.packages) {
									if (unknownPkgSet.delete(pkg.packageid)) {
										let idx = response.unknownPackages.indexOf(pkg.packageid);
										if (idx != -1) {
											response.unknownPackages.splice(idx, 1);
										}
									}
								}
							}
						}
					}

					await this._saveProductInfo(response);
					return resolve(response);
				}

				// Cached path: load local cache and compare against Steam metadata SHAs
				let cached = await this._getCachedProductInfo(apps, packages);
				let metaResult = await this._sendPICSProductInfoRequest(apps, packages, true);

				recordUnknowns(metaResult.unknownAppids, metaResult.unknownPackageids);

				let shaList = {
					apps: {},
					packages: {}
				};
				let missingTokenApps = new Set();
				let missingTokenPackages = new Set();

				for (let app of metaResult.apps) {
					shaList.apps[app.appid] = app.sha ? app.sha.toString('hex') : null;
					if (app.missing_token) {
						missingTokenApps.add(app.appid);
					}
				}

				for (let pkg of metaResult.packages) {
					shaList.packages[pkg.packageid] = pkg.sha ? pkg.sha.toString('hex') : null;
					if (pkg.missing_token) {
						missingTokenPackages.add(pkg.packageid);
					}
				}

				// We want tokens: fetch access tokens for all missing_token items collected across ALL multi-part metadata responses
				if (inclTokens && (missingTokenApps.size > 0 || missingTokenPackages.size > 0)) {
					let tokenlessAppids = apps
						.filter(app => !unknownAppSet.has(app.appid) && missingTokenApps.has(app.appid) && !app.access_token)
						.map(app => app.appid);
					let tokenlessPackages = packages
						.filter(pkg => !unknownPkgSet.has(pkg.packageid) && missingTokenPackages.has(pkg.packageid) && !pkg.access_token)
						.map(pkg => pkg.packageid);

					if (tokenlessAppids.length > 0 || tokenlessPackages.length > 0) {
						let { appTokens, packageTokens } = await this.getProductAccessToken(tokenlessAppids, tokenlessPackages);
						let tokenedCachedApps = [];
						let tokenedCachedPackages = [];

						// Attach retrieved access tokens to products to request
						for (let app of apps) {
							let token = appTokens[app.appid];
							if (token && token != '0') {
								app.access_token = token;
								// If we already have full cached data on disk/RAM, verify its authenticated SHA via metadata
								// so we don't needlessly re-download and rewrite unchanged ownersonly apps every startup.
								if (cached.apps[app.appid] && !cached.apps[app.appid].missingToken && cached.apps[app.appid].sha) {
									tokenedCachedApps.push(app);
								}
							}
						}

						for (let pkg of packages) {
							let token = packageTokens[pkg.packageid];
							if (token && token != '0') {
								pkg.access_token = token;
								if (cached.packages[pkg.packageid] && !cached.packages[pkg.packageid].missingToken && cached.packages[pkg.packageid].sha) {
									tokenedCachedPackages.push(pkg);
								}
							}
						}

						if (tokenedCachedApps.length > 0 || tokenedCachedPackages.length > 0) {
							let authMeta = await this._sendPICSProductInfoRequest(tokenedCachedApps, tokenedCachedPackages, true);
							recordUnknowns(authMeta.unknownAppids, authMeta.unknownPackageids);
							for (let app of authMeta.apps) {
								shaList.apps[app.appid] = app.sha ? app.sha.toString('hex') : null;
								if (!app.missing_token) {
									missingTokenApps.delete(app.appid);
								}
							}
							for (let pkg of authMeta.packages) {
								shaList.packages[pkg.packageid] = pkg.sha ? pkg.sha.toString('hex') : null;
								if (!pkg.missing_token) {
									missingTokenPackages.delete(pkg.packageid);
								}
							}
						}
					}
				}

				// Filter out any apps & packages we already have cached and do not need to be refreshed
				let appsToFetch = apps.filter((app) => {
					if (unknownAppSet.has(app.appid)) {
						return false;
					}
					let cachedApp = cached.apps[app.appid];
					if (!cachedApp) {
						return true;
					}
					if (missingTokenApps.has(app.appid) && !app.access_token && !cachedApp.missingToken) {
						// Don't overwrite full cached info with tokenless data when we didn't get a token
						return false;
					}
					if (cachedApp.missingToken && app.access_token) {
						// Previously cached as public_only/tokenless, and we now have a token to fetch full info
						return true;
					}
					return cachedApp.sha !== shaList.apps[app.appid];
				});

				let packagesToFetch = packages.filter((pkg) => {
					if (unknownPkgSet.has(pkg.packageid)) {
						return false;
					}
					let cachedPkg = cached.packages[pkg.packageid];
					if (!cachedPkg) {
						return true;
					}
					if (missingTokenPackages.has(pkg.packageid) && !pkg.access_token && !cachedPkg.missingToken) {
						return false;
					}
					if (cachedPkg.missingToken && pkg.access_token) {
						return true;
					}
					return cachedPkg.sha !== shaList.packages[pkg.packageid];
				});

				// Request the apps & packages we need to refresh (if we have nothing to refresh / no stale data, skip the full request)
				if (appsToFetch.length > 0 || packagesToFetch.length > 0) {
					let fullResult = await this._sendPICSProductInfoRequest(appsToFetch, packagesToFetch, false);
					applyFullResponse(fullResult);
					await this._saveProductInfo(response);
				}

				// Keep unknown ids out of the returned apps/packages maps even if they were previously stored
				// as null placeholders in the internal PICS cache (they belong in unknownApps/unknownPackages only).
				for (let appid of unknownAppSet) {
					delete cached.apps[appid];
				}
				for (let packageid of unknownPkgSet) {
					delete cached.packages[packageid];
				}

				return resolve({
					apps: Object.assign({}, cached.apps, response.apps),
					packages: Object.assign({}, cached.packages, response.packages),
					unknownApps: response.unknownApps,
					unknownPackages: response.unknownPackages
				});
			} catch (ex) {
				return reject(ex);
			}
		});
	}

	/**
	 * Get info about some apps and/or packages from Steam, but first split it into chunks
	 * @param {int[]|object[]} apps - Array of AppIDs. May be empty. May also contain objects with keys {appid, access_token}
	 * @param {int[]|object[]} packages - Array of package IDs. May be empty. May also contain objects with keys {packageid, access_token}
	 * @param {boolean} [inclTokens=false] - If true, automatically retrieve access tokens if needed
	 * @param {function} [callback]
	 * @param {int} [requestType] - Don't touch
	 * @returns {Promise<{apps: Object<string, {changenumber: number, missingToken: boolean, appinfo: object}>, packages: Object<string, {changenumber: number, missingToken: boolean, packageinfo: object}>, unknownApps: number[], unknownPackages: number[]}>}
	 */
	getProductInfo(apps, packages, inclTokens, callback, requestType) {
		// Adds support for the previous syntax
		if (typeof inclTokens !== 'boolean' && typeof inclTokens === 'function') {
			requestType = callback;
			callback = inclTokens;
			inclTokens = false;
		}

		// Add support for optional callback
		if (!requestType && typeof callback !== 'function') {
			requestType = callback;
			callback = undefined;
		}

		requestType = requestType || PICSRequestType.User;

		// This one actually can take a while, so allow it to go as long as 120 minutes
		return StdLib.Promises.timeoutCallbackPromise(7200000, ['apps', 'packages', 'unknownApps', 'unknownPackages'], callback, async (resolve, reject) => {
			try {
				let response = {
					apps: {},
					packages: {},
					unknownApps: [],
					unknownPackages: []
				};

				// Deduplicate across chunks so duplicate licenses/appids don't cause redundant requests
				let uniquePackages = deduplicateProducts(packages, 'packageid');
				let uniqueApps = deduplicateProducts(apps, 'appid');

				// Split apps + packages into chunks of 1000
				let chunkSize = 1000;
				for (let i = 0; i < uniquePackages.length; i += chunkSize) {
					let packagesChunk = uniquePackages.slice(i, i + chunkSize);
					// Do not include callback in the request, it will be called multiple times
					let result = await this._getProductInfo([], packagesChunk, inclTokens, null, requestType);
					Object.assign(response.apps, result.apps);
					Object.assign(response.packages, result.packages);
					response.unknownApps = response.unknownApps.concat(result.unknownApps);
					response.unknownPackages = response.unknownPackages.concat(result.unknownPackages);
				}
				for (let i = 0; i < uniqueApps.length; i += chunkSize) {
					let appsChunk = uniqueApps.slice(i, i + chunkSize);
					let result = await this._getProductInfo(appsChunk, [], inclTokens, null, requestType);
					Object.assign(response.apps, result.apps);
					Object.assign(response.packages, result.packages);
					response.unknownApps = response.unknownApps.concat(result.unknownApps);
					response.unknownPackages = response.unknownPackages.concat(result.unknownPackages);
				}
				resolve(response);
			} catch (ex) {
				return reject(ex);
			}
		});
	}

	/**
	 * Get access tokens for some apps and/or packages
	 * @param {int[]} apps - Array of appids
	 * @param {int[]} packages - Array of packageids
	 * @param {function} [callback] - First arg is an object of (appid => access token), second is the same for packages, third is array of appids for which tokens are denied, fourth is the same for packages
	 * @returns {Promise<{appTokens: Object<string, string>, packageTokens: Object<string, string>, appDeniedTokens: number[], packageDeniedTokens: number[]}>}
	 */
	getProductAccessToken(apps, packages, callback) {
		let args = ['appTokens', 'packageTokens', 'appDeniedTokens', 'packageDeniedTokens'];
		return StdLib.Promises.timeoutCallbackPromise(300000, args, callback, async (resolve, reject) => {
			try {
				let appTokens = {};
				let packageTokens = {};
				let appDeniedTokens = [];
				let packageDeniedTokens = [];

				apps = apps || [];
				packages = packages || [];

				if (apps.length === 0 && packages.length === 0) {
					return resolve({ appTokens, packageTokens, appDeniedTokens, packageDeniedTokens });
				}

				let sendChunk = (appChunk, pkgChunk) => {
					return new Promise((res, rej) => {
						if (!this.steamID) {
							return rej(new Error('Not logged on'));
						}

						let settled = false;
						let timer = setTimeout(() => {
							if (!settled) {
								settled = true;
								this.removeListener('disconnected', onDisconnect);
								rej(new Error('Request timed out'));
							}
						}, 30000);

						let onDisconnect = () => {
							if (!settled) {
								settled = true;
								clearTimeout(timer);
								rej(new Error('Disconnected'));
							}
						};

						this.once('disconnected', onDisconnect);

						this._send(EMsg.ClientPICSAccessTokenRequest, {
							packageids: pkgChunk,
							appids: appChunk
						}, (body) => {
							if (settled) {
								return;
							}
							settled = true;
							clearTimeout(timer);
							this.removeListener('disconnected', onDisconnect);

							(body.app_access_tokens || []).forEach((app) => {
								appTokens[app.appid] = app.access_token;
							});

							(body.package_access_tokens || []).forEach((pkg) => {
								packageTokens[pkg.packageid] = pkg.access_token;
							});

							if (body.app_denied_tokens) {
								appDeniedTokens.push(...body.app_denied_tokens);
							}

							if (body.package_denied_tokens) {
								packageDeniedTokens.push(...body.package_denied_tokens);
							}

							res();
						});
					});
				};

				let chunkSize = 1000;
				if (apps.length <= chunkSize && packages.length <= chunkSize) {
					await sendChunk(apps, packages);
				} else {
					for (let i = 0; i < packages.length; i += chunkSize) {
						await sendChunk([], packages.slice(i, i + chunkSize));
					}
					for (let i = 0; i < apps.length; i += chunkSize) {
						await sendChunk(apps.slice(i, i + chunkSize), []);
					}
				}

				resolve({
					appTokens,
					packageTokens,
					appDeniedTokens,
					packageDeniedTokens
				});
			} catch (ex) {
				reject(ex);
			}
		});
	}

	/**
	 * @protected
	 */
	_resetChangelistUpdateTimer() {
		this._clearChangelistUpdateTimer();

		if (this.options.enablePicsCache && this.options.changelistUpdateInterval) {
			if (this.options.changelistUpdateInterval < 1000) {
				this._warn(`Option changelistUpdateInterval with value '${this.options.changelistUpdateInterval}' is below the required minimum of '1000'. Clamping to '1000'.`);
				this.options.changelistUpdateInterval = 1000;
			}

			this._changelistUpdateTimer = setTimeout(this._getChangelistUpdate.bind(this), this.options.changelistUpdateInterval);
		}
	}

	/**
	 * @protected
	 */
	_clearChangelistUpdateTimer() {
		if (this._changelistUpdateTimer) {
			clearTimeout(this._changelistUpdateTimer);
			this._changelistUpdateTimer = null;
		}
	}

	/**
	 * @protected
	 */
	_clearLicenseInfoRetryTimer() {
		if (this._licenseInfoRetryTimer) {
			clearTimeout(this._licenseInfoRetryTimer);
			this._licenseInfoRetryTimer = null;
		}
	}

	/**
	 * @protected
	 */
	async _getChangelistUpdate() {
		this._clearChangelistUpdateTimer();

		if (!this.options.enablePicsCache || !this.options.changelistUpdateInterval || !this.steamID) {
			return;
		}

		// First wait for ownership cache to be loaded, so we can calculate ourApps & ourPackages correctly.
		if (!this.picsCache.ownershipModified) {
			this._resetChangelistUpdateTimer();
			return;
		}

		if (this._gettingChangelistUpdate) {
			return;
		}

		this._gettingChangelistUpdate = true;

		try {
			let result = null;
			try {
				result = await this.getProductChanges(this.picsCache.changenumber);
			} catch (ex) {
				this.emit('debug', `Error getting changelist update: ${ex.message}`);
				return;
			}

			let cache = this.picsCache;
			let { appChanges, packageChanges, currentChangeNumber } = result;

			cache.apps = cache.apps || {};
			cache.packages = cache.packages || {};

			appChanges = appChanges.map(app => app.appid);
			packageChanges = packageChanges.map(pkg => pkg.packageid);

			let ourApps = appChanges.filter(appid => this.options.picsCacheAll || cache.apps[appid]);
			let ourPackages = packageChanges.filter(pkgid => this.options.picsCacheAll || cache.packages[pkgid]);

			if (ourApps.length + ourPackages.length === 0) {
				// We're done here
				if (currentChangeNumber != cache.changenumber && cache.changenumber != 0) {
					this.emit('changelist', currentChangeNumber, appChanges, packageChanges);
				}

				cache.changenumber = currentChangeNumber;
				if (this.options.savePicsCache) {
					this._saveFile('changenumber.txt', currentChangeNumber);
				}
				return;
			}

			try {
				// Get any access tokens we may need
				result = await this.getProductAccessToken(ourApps, ourPackages);
			} catch (ex) {
				this.emit('debug', `Error getting tokens for changelist: ${ex.message}`);
				return;
			}

			this.emit('changelist', currentChangeNumber, appChanges, packageChanges);

			let { appTokens, packageTokens } = result;
			cache.changenumber = currentChangeNumber;
			if (this.options.savePicsCache) {
				this._saveFile('changenumber.txt', currentChangeNumber);
			}

			ourApps = ourApps.map((appid) => {
				let token = appTokens[appid];
				return token && token != '0' ? { appid, access_token: token } : appid;
			});

			ourPackages = ourPackages.map((packageid) => {
				let token = packageTokens[packageid];
				return token && token != '0' ? { packageid, access_token: token } : packageid;
			});

			// Fall back to an empty package list in case there's some kind of error. Note: the fallback must be an
			// object with a "packages" key, or the destructure below throws (since it can't destructure undefined).
			let { packages } = await this.getProductInfo(ourApps, ourPackages, false, null, PICSRequestType.Changelist).catch((ex) => {
				this.emit('debug', `Error retrieving product info for changelist packages: ${ex.message}`);
				return { packages: {} };
			});

			// Request info for all the apps in these packages
			let appidSet = new Set();

			for (let pkgid in packages) {
				for (let appid of ((packages[pkgid].packageinfo || {}).appids || [])) {
					appidSet.add(appid);
				}
			}

			if (appidSet.size > 0) {
				try {
					// Request type is changelist, because we need to refresh their pics cache
					await this.getProductInfo(Array.from(appidSet), [], true, undefined, PICSRequestType.Changelist);
				} catch (ex) {
					this.emit('debug', `Error retrieving product info of changed apps: ${ex.message}`);
				}
			}
		} finally {
			this._gettingChangelistUpdate = false;
			if (this.steamID) {
				this._resetChangelistUpdateTimer();
			}
		}
	}

	/**
	 * @param {int} appid
	 * @protected
	 */
	_addAppToCache(appid) {
		if (!this.options.enablePicsCache || appid == 0) {
			return;
		}

		let apps = this.picsCache.apps || {};
		if (apps[appid]) {
			return;
		}

		this.getProductInfo([appid], [], true, null, PICSRequestType.AddToCache).catch(() => {
		});
	}

	/**
	 * Throws error if enablePicsCache option is not enabled or ownershipCached event has not been emitted.
	 * @protected
	 */
	_ensurePicsCache() {
		if (!this.options.enablePicsCache) {
			throw new Error('PICS cache is not enabled.');
		}

		if (!this.picsCache.ownershipModified) {
			throw new Error('No data in PICS package cache yet.');
		}
	}

	/**
	 * Same as _warn(), but only emits a given message once for the lifetime of this client. Ownership checks
	 * (ownsApp, ownsDepot, getOwnedApps, getOwnedDepots, and filtered getOwnedPackages calls) recompute their
	 * result from scratch on every call and aren't cached, so a single package that's missing PICS info would
	 * otherwise produce the same warning over and over if the caller checks ownership of many things in a loop.
	 * @param {string} message
	 * @protected
	 */
	_warnOnce(message) {
		this._warnedMessages = this._warnedMessages || new Set();
		if (this._warnedMessages.has(message)) {
			return;
		}

		this._warnedMessages.add(message);
		this._warn(message);
	}

	/**
	 * Look up a package's packageinfo in the PICS cache, warning (at most once per distinct message) if it isn't
	 * available. Shared by getOwnedApps, getOwnedDepots, and the ownership filter function, which all previously
	 * had their own copy of this same not-in-cache/no-package-info check.
	 * @param {int} packageid
	 * @param {string} context - Used in the warning message, e.g. 'get owned apps for', 'filter'
	 * @returns {object|null} - packageinfo, or null if it isn't available
	 * @protected
	 */
	_getCachedPackageInfo(packageid, context) {
		let cached = this.picsCache.packages[packageid];
		if (!cached) {
			this._warnOnce(`Failed to ${context} package ${packageid}: not in cache`);
			return null;
		}

		if (!cached.packageinfo) {
			this._warnOnce(`Failed to ${context} package ${packageid}: no package info`);
			return null;
		}

		return cached.packageinfo;
	}

	/**
	 * @protected
	 */
	async _getLicenseInfo() {
		if (!this.options.enablePicsCache || !this.steamID) {
			return;
		}

		if (this.steamID.type != SteamID.Type.ANON_USER && !this.licenses) {
			return;
		}

		if (this._loadingLicenseInfo) {
			this._reloadLicenseInfo = true;
			return;
		}

		this._loadingLicenseInfo = true;
		this._reloadLicenseInfo = false;
		this._clearLicenseInfoRetryTimer();
		let runId = ++this._licenseInfoRunId;

		try {
			// Get all owned license id's
			let packageids = this.steamID.type == SteamID.Type.ANON_USER
				? [ANONYMOUS_DEDICATED_SERVER_COMP]
				: this.licenses.map(license => license.package_id);

			let { packages } = await this.getProductInfo([], packageids, true, undefined, PICSRequestType.Licenses);

			if (this._licenseInfoRunId !== runId || !this.steamID || this._reloadLicenseInfo) {
				return;
			}

			// Request info for all the apps in these packages, and only after all packages have been processed
			let appidSet = new Set();

			for (let pkgid in packages) {
				for (let appid of ((packages[pkgid].packageinfo || {}).appids || [])) {
					appidSet.add(appid);
				}
			}

			await this.getProductInfo(Array.from(appidSet), [], true, undefined, PICSRequestType.PackageContents);

			if (this._licenseInfoRunId !== runId || !this.steamID) {
				return;
			}

			// If licenses changed while we were loading, let the finally block reload for the updated
			// license list before emitting ownershipCached so listeners never see uncached packages.
			if (this._reloadLicenseInfo) {
				return;
			}

			this.picsCache.ownershipModified = Date.now();
			this._licenseInfoRetryAttempts = 0;

			/**
			 * @event SteamUser#appOwnershipCached
			 * @deprecated Use {@link SteamUser#event:ownershipCached} instead
			 */

			/**
			 * Emitted when ownership status of packages and apps is loaded and cached.
			 * @event SteamUser#ownershipCached
			 */

			this.emit('appOwnershipCached'); // legacy event name
			this.emit('ownershipCached');
		} catch (ex) {
			this.emit('debug', `Error retrieving license info: ${ex.message}`);

			// Retry with backoff if we're still logged on and this run wasn't superseded
			if (this._licenseInfoRunId === runId && this.options.enablePicsCache && this.steamID) {
				this._licenseInfoRetryAttempts = (this._licenseInfoRetryAttempts || 0) + 1;
				let retryDelay = Math.min(5000 * this._licenseInfoRetryAttempts, 60000);
				this.emit('debug', `Retrying _getLicenseInfo in ${retryDelay}ms (attempt ${this._licenseInfoRetryAttempts})`);
				this._licenseInfoRetryTimer = setTimeout(() => {
					this._licenseInfoRetryTimer = null;
					this._getLicenseInfo();
				}, retryDelay);
			}
		} finally {
			if (this._licenseInfoRunId === runId) {
				this._loadingLicenseInfo = false;
				if (this._reloadLicenseInfo && this.options.enablePicsCache && this.steamID) {
					this._reloadLicenseInfo = false;
					this._getLicenseInfo();
				}
			}
		}
	}

	/**
	 * Get list of appids this account owns. Only works if enablePicsCache option is enabled and ownershipCached event
	 * has been emitted.
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {number[]}
	 */
	getOwnedApps(filter) {
		this._ensurePicsCache();

		let ownedPackages = this.getOwnedPackages(filter);
		let appids = {};

		ownedPackages.forEach((pkgid) => {
			let packageinfo = this._getCachedPackageInfo(pkgid, 'get owned apps for');
			if (!packageinfo) {
				return;
			}

			(packageinfo.appids || []).forEach((appid) => {
				if (!appids[appid]) {
					appids[appid] = true;
				}
			});
		});

		appids = Object.keys(appids).map(appid => parseInt(appid, 10));
		appids.sort(sortNumeric);
		return appids;
	}

	/**
	 * Check if this account owns an app. Only works if enablePicsCache option is enabled and ownershipCached event
	 * has been emitted.
	 * @param {int} appid
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {boolean}
	 */
	ownsApp(appid, filter) {
		return this.getOwnedApps(filter).indexOf(parseInt(appid, 10)) != -1;
	}

	/**
	 * Returns an array of depot IDs this account owns. Only works if enablePicsCache option is enabled and ownershipCached event
	 * has been emitted.
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {number[]}
	 */
	getOwnedDepots(filter) {
		this._ensurePicsCache();

		let ownedPackages = this.getOwnedPackages(filter);
		let depotids = {};

		ownedPackages.forEach((pkgid) => {
			let packageinfo = this._getCachedPackageInfo(pkgid, 'get owned depots for');
			if (!packageinfo) {
				return;
			}

			(packageinfo.depotids || []).forEach((depotid) => {
				if (!depotids[depotid]) {
					depotids[depotid] = true;
				}
			});
		});

		depotids = Object.keys(depotids).map(depotid => parseInt(depotid, 10));
		depotids.sort(sortNumeric);
		return depotids;
	}

	/**
	 * Check if this account owns a depot. Only works if enablePicsCache option is enabled and ownershipCached event
	 * has been emitted.
	 * @param {int} depotid
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {boolean}
	 */
	ownsDepot(depotid, filter) {
		return this.getOwnedDepots(filter).indexOf(parseInt(depotid, 10)) != -1;
	}

	/**
	 * Returns an array of licenses this account owns.
	 * @returns {Proto_CMsgClientLicenseList_License[]}
	 * @protected
	 */
	_getOwnedLicenses() {
		if (this.steamID.type == SteamID.Type.ANON_USER) {
			throw new Error('Anonymous user accounts cannot own licenses');
		}

		if (!this.licenses) {
			throw new Error('We don\'t have our license list yet.');
		}

		return this.licenses;
	}

	/**
	 * Returns an array of package IDs this account owns (different from owned licenses). The filter only
	 * works, if enablePicsCache option is enabled and ownershipCached event has been emitted.
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {number[]}
	 */
	getOwnedPackages(filter) {
		// We're anonymous
		if (this.steamID.type == SteamID.Type.ANON_USER) {
			return [ANONYMOUS_DEDICATED_SERVER_COMP];
		}

		// We're an individual user
		let packages = this._getOwnedLicenses();

		// If passed filter argument is empty, and global ownership filter is set, use it
		if (!filter && this.options.ownershipFilter) {
			filter = this.options.ownershipFilter;
		}

		// Support for the old syntax and behavior (<= v4.22.0)
		if (!filter) {
			// Slight deviation of old behavior: don't return expired licenses
			return this._returnPackages(packages);
		}
		// If filter options is a boolean, we asssume it's excludeSharedLicenses
		if (typeof filter === 'boolean') {
			filter = { excludeShared: filter };
		}

		// New behavior from this point on
		// Handle filter options
		if (typeof filter === 'object') {
			const defaults = {
				excludeFree: false, // By default, include free licenses (FreeOnDemand, NoCost, etc.)
				excludeShared: false, // By default, include shared licenses
				excludeExpiring: false // By default, include licenses that are going to expire in the future (free weekends)
			};

			if (typeof this.options.ownershipFilter === 'object') {
				filter = Object.assign(defaults, this.options.ownershipFilter, filter);
			} else {
				filter = Object.assign(defaults, filter);
			}

			// No PICS cache needed: {F=0,S=1,E=0}, {F=0,S=0,E=0}
			if (!filter.excludeFree && !filter.excludeExpiring) {
				if (filter.excludeShared) {
					packages = packages.filter(license => license.owner_id == this.steamID.accountid);
				}
				return this._returnPackages(packages);
			}
		}

		// From this point, we need PICS cache to be enabled
		this._ensurePicsCache();

		// Determine the filter function
		let packageFilter = null;
		if (typeof filter === 'function') {
			packageFilter = filter;
		} else if (typeof filter === 'object') {
			// Possible options: {F=1,S=1,E=1}, {F=1,S=0,E=1}, {F=0,S=1,E=1}, {F=0,S=0,E=1}, {F=1,S=1,E=0}, {F=1,S=0,E=0}

			const freeLicenseBillingTypes = [
				EBillingType.NoCost,
				EBillingType.GuestPass,
				EBillingType.FreeOnDemand,
				EBillingType.FreeCommercialLicense
			];

			packageFilter = (license) => {

				// If expired, filter it out, regardless of the filter options
				// Assumes: license expired flag <=> package expirytime passed
				if (license.flags & ELicenseFlags.Expired) {
					return false;
				}

				// If exclude shared licenses
				if (filter.excludeShared && license.owner_id !== this.steamID.accountid) {
					return false;
				}

				let pkg = this._getCachedPackageInfo(license.package_id, 'filter');
				if (!pkg) {
					return false;
				}

				// If exclude all free (sub 0 is covered by NoCost)
				if (filter.excludeFree && freeLicenseBillingTypes.includes(pkg.billingtype)) {
					return false;
				}

				// If exclude all expiring licenses (not free promotions, which are yours to keep permanently)
				// noinspection RedundantIfStatementJS
				if (
					filter.excludeExpiring &&
					(
						pkg.billingtype == EBillingType.GuestPass ||
						(pkg.extended && pkg.extended.expirytime && !pkg.extended.freepromotion)
					)
				) {
					// return false, since this license is temporary (but not expired, as expired has been filtered out already)
					return false;
				}

				return true;
			};
		}

		if (packageFilter === null) {
			this._warn('Somehow neither a function, or a filter object, is provided for the ownership filter function');
		}

		return this._returnPackages(packages, packageFilter);
	}

	/**
	 * Note: The reason why ELicenseFlags.Expired licenses are not filtered out from the beginning of getOwnedPackages(),
	 * 		 is so people who provide a filter function as argument can choose to keep them included.
	 * @param {Proto_CMsgClientLicenseList_License[]} packages - this.licenses
	 * @param {PackageFilterFunction} packageFilter - A filter function
	 * @protected
	 */
	_returnPackages(packages, packageFilter) {
		// If no packageFilter is provided, only keep non-expired licenses
		packageFilter = packageFilter || (license => !(license.flags & ELicenseFlags.Expired));
		packages = packages.filter(packageFilter);
		let packageIds = packages.map(license => license.package_id);
		packageIds.sort(sortNumeric);
		return packageIds;
	}

	/**
	 * Check if this account owns a package. Only works if enablePicsCache option is enabled and ownershipCached event
	 * has been emitted.
	 * @param {int|string} packageid
	 * @param {PackageFilter|PackageFilterFunction} filter - Options for what counts for ownership, or a custom filter function
	 * @returns {boolean}
	 */
	ownsPackage(packageid, filter) {
		return this.getOwnedPackages(filter).indexOf(parseInt(packageid, 10)) != -1;
	}

	/**
	 * Redeem a product code on this account.
	 * @param {string} key
	 * @param {function} [callback] - Args (eresult value, SteamUser.EPurchaseResult value, object of (packageid => package names)
	 * @returns {Promise<{purchaseResultDetails: EPurchaseResult, packageList: Object<string, string>}>}
	 */
	redeemKey(key, callback) {
		return StdLib.Promises.timeoutCallbackPromise(90000, ['purchaseResultDetails', 'packageList'], callback, (resolve, reject) => {
			this._send(EMsg.ClientRegisterKey, { key: key }, (body) => {
				let packageList = {};

				let receiptDetails = BinaryKVParser.parse(body.purchase_receipt_info).MessageObject;
				if (receiptDetails.LineItemCount > 0) {
					receiptDetails.lineitems.forEach((pkg) => {
						let packageID = pkg.PackageID || pkg.packageID || pkg.packageid;
						packageList[packageID] = pkg.ItemDescription;
					});
				}

				let err = Helpers.eresultError(body.eresult);
				if (err) {
					err.purchaseResultDetails = body.purchase_result_details;
					err.packageList = packageList;
					reject(err);
				} else {
					resolve({
						purchaseResultDetails: body.purchase_result_details,
						packageList
					});
				}
			});
		});
	}

	/**
	 * Request licenses for one or more free-on-demand apps.
	 * @param {int[]} appIDs
	 * @param {function} [callback] - Args (err, array of granted packageids, array of granted appids)
	 * @returns {Promise<{grantedPackageIds: number[], grantedAppIds: number[]}>}
	 */
	requestFreeLicense(appIDs, callback) {
		if (!Array.isArray(appIDs)) {
			appIDs = [appIDs];
		}

		return StdLib.Promises.timeoutCallbackPromise(10000, ['grantedPackageIds', 'grantedAppIds'], callback, (resolve, reject) => {
			this._send(EMsg.ClientRequestFreeLicense, { appids: appIDs }, (body) => {
				if (body.eresult != EResult.OK) {
					reject(Helpers.eresultError(body.eresult));
				} else {
					resolve({
						grantedPackageIds: body.granted_packageids,
						grantedAppIds: body.granted_appids
					});
				}
			});
		});
	}

	/**
	 * Gets your legacy CD key for a game in your library which uses CD keys
	 * @param {number} appid
	 * @param {function} [callback]
	 * @returns {Promise<{key: string}>}
	 */
	getLegacyGameKey(appid, callback) {
		return StdLib.Promises.timeoutCallbackPromise(10000, null, callback, (resolve, reject) => {
			let request = Buffer.alloc(4);
			request.writeUInt32LE(appid);
			this._send(EMsg.ClientGetLegacyGameKey, request, (body) => {
				let responseAppId = body.readUint32();
				if (responseAppId != appid) {
					// Is this even possible?
					return reject(new Error(`Received response for wrong appid ${responseAppId}`));
				}

				let eresult = body.readUint32();
				let err = Helpers.eresultError(eresult);
				if (err) {
					return reject(err);
				}

				let keyLength = body.readUint32();
				if (keyLength == 0) {
					// Unsure if this is possible
					return reject(new Error('No key returned'));
				}

				let key = body.readCString();
				if (key.length != keyLength - 1) {
					// keyLength includes the null terminator
					return reject(new Error(`Incorrect key length: expected ${keyLength - 1} but got ${key.length}`));
				}

				return resolve({ key });
			});
		});
	}
}

SteamUserBase.prototype._handlerManager.add(EMsg.ClientLicenseList, function(body) {
	this.emit('licenses', body.licenses);
	this.licenses = body.licenses;

	// Request info for our licenses
	this._getLicenseInfo();
});

SteamUserBase.prototype._handlerManager.add(EMsg.ClientPlayingSessionState, function(body) {
	this._playingBlocked = body.playing_blocked;
	this.emit('playingState', body.playing_blocked, body.playing_app);
	this.playingState = { blocked: body.playing_blocked, appid: body.playing_app };
});

function parsePICSApp(app) {
	let appinfo = null;
	if (app.buffer) {
		let appInfoVdf = app.buffer.toString('utf8');
		// It seems that Steam appends a NUL byte. Unsure if this is universal or not, but to make sure
		// that things work regardless of whether there's a NUL byte at the end, just remove it if it's there.
		appInfoVdf = appInfoVdf.replace(/\0$/, '');
		let parsed = VDF.parse(appInfoVdf);
		appinfo = parsed ? parsed.appinfo || null : null;
	}

	return {
		sha: app.sha ? app.sha.toString('hex') : null,
		changenumber: app.change_number,
		missingToken: !!app.missing_token,
		appinfo
	};
}

function parsePICSPackage(pkg) {
	let packageinfo = null;
	if (pkg.buffer) {
		let parsed = BinaryKVParser.parse(pkg.buffer);
		packageinfo = parsed ? parsed[pkg.packageid] || null : null;
	}

	return {
		sha: pkg.sha ? pkg.sha.toString('hex') : null,
		changenumber: pkg.change_number,
		missingToken: !!pkg.missing_token,
		packageinfo
	};
}

function deduplicateProducts(items, idKey) {
	let seen = new Map();
	let result = [];

	for (let item of (items || [])) {
		let isObj = typeof item === 'object' && item !== null;
		let id = parseInt(isObj ? item[idKey] : item, 10);
		if (isNaN(id)) {
			continue;
		}
		if (seen.has(id)) {
			// If a later entry carries an access_token and the earlier one didn't, preserve the token
			let existingIdx = seen.get(id);
			let existing = result[existingIdx];
			if (isObj && item.access_token && !(typeof existing === 'object' && existing !== null && existing.access_token)) {
				result[existingIdx] = item;
			}
			continue;
		}
		seen.set(id, result.length);
		result.push(item);
	}

	return result;
}

function sortNumeric(a, b) {
	if (a < b) {
		return -1;
	} else if (a > b) {
		return 1;
	}

	return 0;
}

module.exports = SteamUserApps;
