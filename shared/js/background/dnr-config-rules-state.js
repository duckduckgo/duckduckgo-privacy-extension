/**
 * Bookkeeping for declarativeNetRequest rulesets generated from a
 * configuration: each configuration's rules live in their own rule ID range
 * (see ruleIdRangeByConfigName), together with an "etag rule" recording the
 * configuration version they were generated from, and the state they were
 * generated for is saved in settings.
 *
 * Kept apart from dnr-config-rulesets.js, so that it can be used without
 * that module's dependencies (e.g. by the embedded extension).
 */
import settings from './settings';
import { findExistingDynamicRule, SETTING_PREFIX, ruleIdRangeByConfigName } from './dnr-utils';
import { generateDNRRule } from '@duckduckgo/ddg2dnr/lib/utils';

/**
 * A dummy etag rule is saved with the declarativeNetRequest rules generated for
 * each configuration. That way, a consistent extension state (between tds
 * configurations, extension settings and declarativeNetRequest rules) can be
 * ensured.
 * @param {number} id
 * @param {string} etag
 * @returns {chrome.declarativeNetRequest.Rule}
 */
function generateEtagRule(id, etag) {
    return generateDNRRule({
        id,
        priority: 1,
        actionType: 'allow',
        urlFilter: etag,
        requestDomains: ['etag.invalid'],
    });
}

/**
 * The state saved for a configuration's rules, if any.
 * @param {string} configName
 * @returns {Record<string, any> | undefined}
 */
export function getConfigRulesState(configName) {
    return settings.getSetting(SETTING_PREFIX + configName);
}

/**
 * Check if the declarativeNetRequest rules for a configuration need to be
 * updated. Returns true if so, false if they are already up to date.
 * @param {string} configName
 * @param {Object} expectedState
 * @returns {Promise<boolean>}
 */
export async function configRulesNeedUpdate(configName, expectedState) {
    const settingValue = getConfigRulesState(configName);

    // No setting saved for the configuration yet, this is likely the first time
    // it has been updated - rules definitely need to be updated.
    if (!settingValue) {
        return true;
    }

    // To be sure the rules are up to date, there must be an expected etag.
    if (!expectedState.etag) {
        return true;
    }

    // If any of the setting values aren't as expected, the rules could be out
    // of date.
    for (const [key, value] of Object.entries(expectedState)) {
        if (settingValue[key] !== value) {
            return true;
        }
    }

    // Find the etag rule for this configuration.
    const [etagRuleId] = ruleIdRangeByConfigName[configName];
    const existingEtagRule = await findExistingDynamicRule(etagRuleId);

    // If none exists, the rules definitely need to be updated.
    if (!existingEtagRule) {
        return true;
    }

    // Otherwise, the rules only need be updated if the etags no longer match.
    return existingEtagRule.condition.urlFilter !== expectedState.etag;
}

/**
 * All the rule IDs in a configuration's range.
 * @param {string} configName
 * @returns {number[]}
 */
function ruleIdsInRange(configName) {
    const [ruleIdStart, ruleIdEnd] = ruleIdRangeByConfigName[configName];
    const ruleIds = [];
    for (let i = ruleIdStart; i <= ruleIdEnd; i++) {
        ruleIds.push(i);
    }
    return ruleIds;
}

/**
 * Remove a configuration's declarativeNetRequest rules and the state saved for them.
 * @param {string} configName
 * @returns {Promise<void>}
 */
export async function clearConfigRules(configName) {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: ruleIdsInRange(configName), addRules: [] });
    settings.removeSetting(SETTING_PREFIX + configName);
}

/**
 * Update the declarativeNetRequest rules and corresponding state in settings
 * for a configuration.
 * @param {string} configName
 * @param {Object} latestState
 * @param {chrome.declarativeNetRequest.Rule[]} rules
 * @param {Object} [matchDetailsByRuleId]
 * @returns {Promise<boolean>}
 *   True if the rules were installed, false if they were not (e.g. too many).
 */
export async function updateConfigRules(configName, latestState, rules, matchDetailsByRuleId = {}) {
    const [ruleIdStart, ruleIdEnd] = ruleIdRangeByConfigName[configName];
    const etagRuleId = ruleIdStart;
    const maxNumberOfRules = ruleIdEnd - ruleIdStart;

    const { etag } = latestState;

    if (!rules) {
        console.error('No declarativeNetRequest rules generated for configuration: ', configName, '(Etag: ', etag, ')');
        return false;
    }

    // Add the new etag rule.
    rules.push(generateEtagRule(etagRuleId, etag));

    if (rules.length > maxNumberOfRules) {
        console.error(
            'Too many declarativeNetRequest rules generated for configuration: ',
            configName,
            '(Etag: ',
            etag,
            ', Rules generated: ',
            rules.length,
            ')',
        );
        return false;
    }

    // Install the updated rules, removing any existing rules for the configuration.
    await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: ruleIdsInRange(configName),
        addRules: rules,
    });

    // Then update the setting entry.
    const settingName = SETTING_PREFIX + configName;
    const settingValue = {
        matchDetailsByRuleId,
    };
    for (const key of Object.keys(latestState)) {
        settingValue[key] = latestState[key];
    }

    settings.updateSetting(settingName, settingValue);
    return true;
}
