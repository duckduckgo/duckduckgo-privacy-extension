import { getExtensionVersion } from './wrapper';
import settings from './settings';
import tdsStorage from './storage/tds';
import trackers from './trackers';
import { isFeatureEnabled } from './utils';
import { ensureGPCHeaderRule } from './dnr-gpc';
import { ensureServiceWorkerInitiatedRequestExceptions } from './dnr-service-worker-initiated';
import { getDenylistedDomains } from './dnr-user-allowlist';
import { SETTING_PREFIX, ruleIdRangeByConfigName } from './dnr-utils';
import { configRulesNeedUpdate, updateConfigRules } from './dnr-config-rules-state';
import { generateExtensionConfigurationRuleset } from '@duckduckgo/ddg2dnr/lib/extensionConfiguration';
import { generateTdsRuleset } from '@duckduckgo/ddg2dnr/lib/tds';
import { generateCombinedConfigBlocklistRuleset } from '@duckduckgo/ddg2dnr/lib/combined';

/**
 * Utility function that takes the extension config, and returns a minimal
 * config Object with disabled/unsupported features + unnecessary metadata
 * removed.
 * Note: Does not mutate the original config Object, but the returned config is
 *       equally not safe to mutate as it shares some Object references.
 * @param {Object} config
 * @returns {Object}
 */
function minimalConfig({ unprotectedTemporary, features }) {
    const result = { features: {}, unprotectedTemporary };

    for (const featureName of Object.keys(features)) {
        if (isFeatureEnabled(featureName)) {
            result.features[featureName] = features[featureName];
        }
    }

    return result;
}

/**
 * Utility function to regenerate the declarativeNetRequest rules for the
 * extension configuration (extension-config.json). The configuration's value
 * and etag can optionally be passed in (e.g. when the configuration has just
 * been updated), but will be read from settings storage otherwise.
 * @param {string?} etag
 * @param {object?} configValue
 * @returns {Promise<void>}
 */
export async function updateExtensionConfigRules(etag = null, configValue = null) {
    const extensionVersion = getExtensionVersion();
    const denylistedDomains = getDenylistedDomains();

    const latestState = {
        extensionVersion,
        denylistedDomains: denylistedDomains.join(),
        etag,
    };

    if (!configValue) {
        configValue = tdsStorage.config;
    }

    if (!etag) {
        const settingName = SETTING_PREFIX + 'config';
        const settingValue = settings.getSetting(settingName);
        if (!settingValue?.etag) {
            // Should not be possible, but if the etag is unknown at this point
            // there's not much that can be done.
            return;
        }
        latestState.etag = settingValue.etag;
    }

    if (!(await configRulesNeedUpdate('config', latestState))) {
        return;
    }

    const [ruleIdStart] = ruleIdRangeByConfigName.config;
    const { ruleset, matchDetailsByRuleId } = await generateExtensionConfigurationRuleset(
        minimalConfig(configValue),
        denylistedDomains,
        chrome.declarativeNetRequest.isRegexSupported,
        ruleIdStart + 1,
    );

    await updateConfigRules('config', latestState, ruleset, matchDetailsByRuleId);
}

export async function updateCombinedConfigBlocklistRules() {
    const extensionVersion = getExtensionVersion();
    const denylistedDomains = getDenylistedDomains();
    const tdsEtag = settings.getSetting('tds-etag');
    const combinedState = {
        etag: `${settings.getSetting('config-etag')}-${tdsEtag}`,
        denylistedDomains: denylistedDomains.join(),
        extensionVersion,
    };
    // require a blocklist before generating rules - config is optional
    if (tdsEtag && (await configRulesNeedUpdate('combined', combinedState))) {
        const { ruleset, matchDetailsByRuleId } = generateCombinedConfigBlocklistRuleset(
            tdsStorage.tds,
            minimalConfig(tdsStorage.config),
            denylistedDomains,
            ruleIdRangeByConfigName.combined[0] + 1,
        );
        await updateConfigRules('combined', combinedState, ruleset, matchDetailsByRuleId);
    }
}

let ruleUpdateLock = Promise.resolve();
/**
 * tdsStorage.onUpdate listener which is called when the configurations are
 * updated and when the background ServiceWorker is restarted.
 * Note: Only exported for use by unit tests, do not call manually.
 * @param {import('./components/resource-loader').ResourceName} configName
 * @param {string} etag
 * @param {object} configValue
 * @returns {Promise}
 */
export async function onConfigUpdate(configName, etag, configValue) {
    const extensionVersion = getExtensionVersion();
    console.log('update', configName, etag, configValue);
    // Run an async lock on all blocklist updates so the latest update is always processed last
    ruleUpdateLock = ruleUpdateLock.then(async () => {
        // TDS (aka the block list).
        if (configName === 'tds') {
            const [ruleIdStart] = ruleIdRangeByConfigName[configName];
            const latestState = { etag, extensionVersion };
            if (!(await configRulesNeedUpdate(configName, latestState))) {
                return;
            }

            // All tds storage must have loaded before we can be sure that the surrogates are set
            await tdsStorage.ready();
            const supportedSurrogates = new Set(Object.keys(trackers.surrogateList));

            const { ruleset, matchDetailsByRuleId } = await generateTdsRuleset(
                configValue,
                supportedSurrogates,
                '/web_accessible_resources/',
                chrome.declarativeNetRequest.isRegexSupported,
                ruleIdStart + 1,
            );

            await updateConfigRules(configName, latestState, ruleset, matchDetailsByRuleId);
            // Extension configuration.
        } else if (configName === 'config') {
            await updateExtensionConfigRules(etag, configValue);
            await ensureGPCHeaderRule(configValue);
            await ensureServiceWorkerInitiatedRequestExceptions(configValue);
        }
        // combined rules (cookie blocking)
        await updateCombinedConfigBlocklistRules();
    });
    await ruleUpdateLock;
}
